#!/usr/bin/env python3
"""The DEV pod check's own checks (run by scripts/check.sh, no network, no credentials): SEC's P1-P5 for
.github/workflows/rehearsal-podcheck.yml and scripts/podcheck.py.

1. The workflow, read line by line: workflow_dispatch only with no inputs, main only, environment dev-rehearsal,
   permissions contents: read alone, one non-cancelling concurrency group, timeouts, the only action actions/checkout
   pinned to a full SHA without persisted credentials, the secret once (the sign-in step's env, piped to the script's
   stdin), no ${{ }} in a run: script, and the cleanup step if: always().
2. The driver against a fake DEV (no network): every path, and what it must never do: start a machine when the
   allocation reads above USD 1.00 or the offer can't fit; delete a machine control hasn't read stopped or failed;
   touch any machine but the one it started, or any project but DEV's class project; print the secret or the cookie;
   leave the cookie or machine file behind; keep a cookie file anything but 0600.
3. Each rule's mutant (of the workflow's text or the driver's source) must be refused.
"""
import importlib.util, io, os, re, stat, subprocess, sys, tempfile, threading, time, types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "rehearsal-podcheck.yml")
DRIVER = os.path.join(ROOT, "scripts", "podcheck.py")
SHA40 = re.compile(r"@[0-9a-f]{40}( #.*)?$")
SECRET = "S" * 20 + "_-" + "t" * 21  # (43 base64url characters; a test value)
COOKIE_VALUE = "ck_" + "v" * 40
MID = "mch_" + "a" * 20
MID2 = "mch_" + "b" * 20  # (a second machine of the harness's, only in the lost-start list rows)
PRJ = "prj_dev00000000000000001"

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else f": {detail}"))
    if not ok:
        fails += 1


# ---------------------------------------------------------------- 1. the workflow's text

def code(text):
    return [(len(r) - len(r.lstrip(" ")), r.strip()) for r in text.splitlines() if r.strip() and not r.strip().startswith("#")]


def workflow_problems(text):
    p = []
    c = code(text)
    if [s for i, s in c if i == 0] != ["name: rehearsal-podcheck", "on:", "permissions:", "concurrency:", "jobs:"]:
        p.append("top-level keys")
    lines = [s for _, s in c]
    i = lines.index("on:") if "on:" in lines else -1
    if i < 0 or lines[i + 1] != "workflow_dispatch:" or c[i + 2][0] == 0 and False:
        p.append("trigger")
    trig = []
    for ind, s in c[i + 1:]:
        if ind == 0:
            break
        trig.append(s)
    if trig != ["workflow_dispatch:"]:
        p.append(f"triggers are not workflow_dispatch alone: {trig}")
    for bad in ("pull_request", "schedule", "push:", "workflow_run", "workflow_call", "inputs:", "pull_request_target"):
        if any(bad in s for s in lines):
            p.append(f"{bad} appears")
    perms = []
    j = lines.index("permissions:") if "permissions:" in lines else -1
    for ind, s in c[j + 1:]:
        if ind == 0:
            break
        perms.append(s)
    if perms != ["contents: read"] or sum(1 for s in lines if s.startswith("permissions")) != 1:
        p.append(f"permissions are not contents: read alone: {perms}")
    if "group: rehearsal-podcheck" not in lines or "cancel-in-progress: false" not in lines:
        p.append("not one non-cancelling concurrency group")
    if [s for s in lines if s.startswith("if: github.ref")] != ["if: github.ref == 'refs/heads/main'"]:
        p.append("not limited to main")
    if [s for s in lines if s.startswith("environment:")] != ["environment: dev-rehearsal"]:
        p.append("environment is not dev-rehearsal")
    if "runs-on: ubuntu-24.04" not in lines or not any(s.startswith("timeout-minutes:") for s in lines):
        p.append("not GitHub-hosted with a timeout")
    uses = [s for s in lines if "uses:" in s]
    if len(uses) != 1 or not uses[0].startswith("- uses: actions/checkout@") or not SHA40.search(uses[0]):
        p.append(f"actions other than one SHA-pinned checkout: {uses}")
    if "persist-credentials: false" not in lines:
        p.append("checkout persists credentials")
    if text.count("secrets.") != 1 or "HARNESS_SECRET: ${{ secrets.HARNESS_SECRET }}" not in lines:
        p.append("the secret isn't referenced exactly once, as the sign-in step's env")
    runs = [s for s in lines if s.startswith("run:")]
    if runs != ["run: printf '%s' \"$HARNESS_SECRET\" | python3 -I scripts/podcheck.py signin",
                "run: python3 -I scripts/podcheck.py run", "run: python3 -I scripts/podcheck.py cleanup"]:
        p.append(f"the steps aren't sign-in (secret on stdin), run, cleanup: {runs}")
    if any("${{" in s for s in runs) or any(re.search(r"\bset\s+-[a-z]*x", s) for s in lines):
        p.append("an expression or set -x in a run: line")
    # (the cleanup step runs whatever happened before it)
    k = next((n for n, s in enumerate(lines) if s == "run: python3 -I scripts/podcheck.py cleanup"), None)
    if k is None or "if: always()" not in lines[max(0, k - 3):k]:
        p.append("the cleanup step isn't if: always()")
    return p


# ---------------------------------------------------------------- 2. the driver against a fake DEV

def load(src):
    mod = types.ModuleType("podcheck_under_test")
    exec(compile(src, DRIVER, "exec"), mod.__dict__)
    return mod


class FakeDev:
    """DEV's control as the driver sees it. `script` overrides per scenario."""

    def __init__(self, allocation=1_000_000, price=400_000, stages=("provisioning", "booting", "installing", "awaiting_key"),
                 fail_start=None, stop_states=("stopping", "stopped"), delete_answers=((409, "invalidState"), (200, None)),
                 after_delete=404, signin_status=200, start_mode="ok", list_status=200, list_next=None, second=False, quote=None):
        self.allocation, self.price, self.stages = allocation, price, list(stages)
        self.fail_start, self.stop_states, self.delete_answers = fail_start, list(stop_states), list(delete_answers)
        self.after_delete, self.signin_status = after_delete, signin_status
        self.start_mode, self.list_status, self.list_next, self.second = start_mode, list_status, list_next, second
        self.quote = quote
        self.second_stopped = self.second_deleted = False
        self.calls, self.started, self.stopped, self.deleted = [], 0, False, False

    def __call__(self, method, path, body=None, cookie=None, auth=None):
        self.calls.append((method, path, cookie is not None, auth is not None))
        if path.startswith("/v1/auth/harness?run="):
            if auth != SECRET:
                return 403, {}, {"error": {"code": "forbidden"}}
            hdr = {"set-cookie": f"__Host-sbgpu_session={COOKIE_VALUE}; Path=/; Secure; HttpOnly"} if self.signin_status == 200 else {}
            return self.signin_status, hdr, {"ok": True} if self.signin_status == 200 else {"error": {"code": "forbidden"}}
        if cookie != COOKIE_VALUE:
            return 401, {}, {"error": {"code": "unauthorized"}}
        if (method, path) == ("GET", "/v1/me"):
            return 200, {}, {"projects": [{"projectId": PRJ, "role": "member", "memberId": "mbr_h"}]}
        if (method, path) == ("GET", f"/v1/projects/{PRJ}/spend"):
            return 200, {}, {"meters": [{"holder": {"kind": "member", "memberId": "mbr_h"}, "amount": self.allocation, "remaining": self.allocation}]}
        if (method, path) == ("POST", f"/v1/projects/{PRJ}/quote"):
            if self.quote is not None:
                return 200, {}, self.quote
            return 200, {}, {"canStart": True, "offers": [{"gpuType": "rtx_4000_ada", "gpuCount": 1, "pricePerHour": {"providerCost": self.price, "margin": 0, "total": self.price}}]}
        if (method, path) == ("POST", f"/v1/projects/{PRJ}/machines"):
            assert body["maxPricePerHour"] == self.price
            if self.start_mode == "lost-before":  # (no answer, and nothing made)
                return 0, {}, None
            self.started += 1
            if self.start_mode == "lost":  # (made, but the answer never arrives)
                return 0, {}, None
            if self.start_mode == "malformed":
                return 200, {}, {"id": "not-an-id"}
            return 200, {}, {"id": MID, "state": "starting"}
        if (method, path) == ("GET", f"/v1/projects/{PRJ}/machines"):
            if self.list_status != 200:
                return self.list_status, {}, {"error": {"code": "unavailable"}}
            items = ([{"id": MID, "state": "running"}] if self.started and not self.deleted else []) + ([{"id": MID2, "state": "running"}] if self.second and not self.second_deleted else [])
            return 200, {}, {"items": items, "next": self.list_next}
        if path.startswith(f"/v1/machines/{MID2}"):  # (the second machine: stops and deletes cleanly)
            if method == "POST" and path.endswith("/stop"):
                self.second_stopped = True
                return 200, {}, {"id": MID2, "state": "stopping"}
            if method == "DELETE":
                self.second_deleted = self.second_stopped
                return (200, {}, {"ok": True}) if self.second_stopped else (409, {}, {"error": {"code": "invalidState"}})
            if self.second_deleted:
                return 404, {}, {"error": {"code": "notFound"}}
            return 200, {}, {"id": MID2, "state": "stopped" if self.second_stopped else "running", "spent": {"total": 10_000, "providerCost": 10_000}}
        if path == f"/v1/machines/{MID}":
            if method == "GET":
                if self.deleted:
                    return self.after_delete, {}, {"error": {"code": "notFound"}} if self.after_delete == 404 else {"id": MID, "state": "deleted"}
                if self.stopped:
                    st = self.stop_states.pop(0) if len(self.stop_states) > 1 else self.stop_states[0]
                    return 200, {}, {"id": MID, "state": st, "startStage": None, "spent": {"total": 120_000, "providerCost": 120_000}}
                if self.fail_start:
                    return 200, {}, {"id": MID, "state": "failed", "startStage": None, "startFailure": self.fail_start}
                stage = self.stages.pop(0) if len(self.stages) > 1 else self.stages[0]
                state = "starting" if stage in ("provisioning",) else "running"
                return 200, {}, {"id": MID, "state": state, "startStage": stage, "startFailure": None}
            if method == "DELETE":
                st, c = self.delete_answers.pop(0) if len(self.delete_answers) > 1 else self.delete_answers[0]
                if st == 200:
                    self.deleted = True
                return st, {}, {"ok": True} if st == 200 else {"error": {"code": c}}
        if (method, path) == ("POST", f"/v1/machines/{MID}/stop"):
            self.stopped = True
            return 200, {}, {"id": MID, "state": "stopping"}
        if (method, path) == ("POST", "/v1/auth/sign-out"):
            return 200, {}, {"ok": True}
        return 599, {}, {"error": {"code": "unexpected", "path": path}}


def scenario(mod, fake, steps=("signin", "run", "cleanup"), secret=SECRET, run_id="47865640681"):
    """Run the driver's steps against `fake` with a fake clock: (results per step, output text, state dir)."""
    d = tempfile.mkdtemp(prefix="podcheck-test-")
    out = []
    t = [0.0]
    mk = lambda: mod.Driver(transport=fake, sleep=lambda s: t.__setitem__(0, t[0] + s), clock=lambda: t[0],  # noqa: E731
                            out=out.append, state_dir=os.path.join(d, "podcheck"))
    res = {}
    for s in steps:
        drv = mk()
        try:
            if s == "signin":
                drv.signin(secret, run_id)
            elif s == "run":
                drv.run()
            else:
                drv.cleanup()
            res[s] = "ok"
        except mod.Fail as e:
            res[s] = f"fail: {e}"
            out.append(f"FAIL {e}")
        except Exception as e:  # (a crash is a failure of the driver, recorded as such)
            res[s] = f"crash: {type(e).__name__}: {e}"
    return res, "\n".join(out), os.path.join(d, "podcheck")


def stamp_problems(src):
    """The stamp is the clock's UTC time: two moments 15 s apart across UTC midnight, read with TZ=EST5 (so local
    time differs), must print exactly 23:59:45Z and 00:00:00Z."""
    m = load(src)
    old_tz = os.environ.get("TZ")
    os.environ["TZ"] = "EST5"
    time.tzset()
    out, real = io.StringIO(), sys.stdout
    try:
        clock = iter([86400.0 - 15, 86400.0])
        m._now = lambda: next(clock)
        sys.stdout = out
        m.say("provisioning")
        m.say("booting")
        m.drain(5)
    except Exception as e:
        return [f"say() raises {type(e).__name__}"]
    finally:
        sys.stdout = real
        if old_tz is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = old_tz
        time.tzset()
    got = out.getvalue().splitlines()
    return [] if got == ["23:59:45Z provisioning", "00:00:00Z booting"] else [f"the stamp isn't the clock's UTC time: {got}"]


def refusal_problems(src):
    """main() on a refused run (an allocation of USD 3.00) prints its stamped FAIL line and exits 1."""
    m = load(src)
    m.POLL_S = 0  # (a mutant that lets the run go on polls the fake, never the real clock's 15 s)
    out, real = io.StringIO(), sys.stdout
    with tempfile.TemporaryDirectory() as d:
        env = {k: os.environ.get(k) for k in ("RUNNER_TEMP", "GITHUB_STEP_SUMMARY", "RUN_ID")}
        os.environ.update(RUNNER_TEMP=d, GITHUB_STEP_SUMMARY=os.path.join(d, "summary.md"), RUN_ID="47865640681")
        sys.stdout = out
        try:
            fk = FakeDev(allocation=3_000_000)
            rcs = [m.main(["signin"], stdin=io.StringIO(SECRET), transport=fk), m.main(["run"], transport=fk)]
        except Exception as e:
            return [f"main() raises {type(e).__name__}"]
        finally:
            sys.stdout = real
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
    lines = out.getvalue().splitlines()
    ok = rcs == [0, 1] and any(re.match(r"[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z podcheck: FAIL: allocation:", l) for l in lines)
    return [] if ok else [f"a refused run doesn't print its stamped FAIL line: {rcs} {lines}"]


def output_problems(src):
    """A whole run through main(): every line, the provisioning polls included, stamped and flushed as it's written;
    then, for each bad stdout (its reader gone; failing only on flush; full, its reader idle), a fresh run's cleanup
    still stops, deletes and signs out within seconds (the run never waits on stdout)."""
    p = []
    m = load(src)
    m.POLL_S, m.DRAIN_S = 0, 0.3  # (the fake answers at once; main() waits for the log only briefly)
    flushed = []
    release = threading.Event()

    class Counting(io.StringIO):
        def flush(self):
            flushed.append(self.getvalue().count("\n"))

    class Slow(Counting):
        def write(self, s):
            time.sleep(0.02)  # (a slow reader: main() must still return with its whole log written)
            return io.StringIO.write(self, s)

    class Broken(io.StringIO):
        def write(self, s):
            raise BrokenPipeError(32, "Broken pipe")

        def flush(self):
            raise BrokenPipeError(32, "Broken pipe")

    class FlushBroken(io.StringIO):
        def flush(self):
            raise BrokenPipeError(32, "Broken pipe")

    class Full(io.StringIO):
        def write(self, s):
            release.wait()  # (a pipe whose reader never reads: the write never returns while the test runs)
            return len(s)

    def run_main(argv, fk, **k):
        out = {}
        th = threading.Thread(target=lambda: out.setdefault("rc", m.main(argv, transport=fk, **k)), daemon=True)
        th.start()
        th.join(5)
        return out.get("rc", "blocked")

    real = sys.stdout
    with tempfile.TemporaryDirectory() as d:
        env = {k: os.environ.get(k) for k in ("RUNNER_TEMP", "GITHUB_STEP_SUMMARY", "RUN_ID")}
        os.environ.update(RUNNER_TEMP=d, GITHUB_STEP_SUMMARY=os.path.join(d, "summary.md"), RUN_ID="47865640681")
        try:
            sys.stdout = out = Slow()
            m.DRAIN_S = 4
            fk = FakeDev()
            rcs = [run_main(["signin"], fk, stdin=io.StringIO(SECRET)), run_main(["run"], fk), run_main(["cleanup"], fk)]
            lines = out.getvalue().splitlines()  # (read the moment cleanup returned)
            m.DRAIN_S = 0.3
            if not lines or not lines[-1].endswith("sign-out: HTTP 200"):
                p.append(f"main() returns before its log is written: last line {lines[-1:] }")
            if rcs != [0, 0, 0] or not any("machine: state=" in l for l in lines) \
                    or not all(re.match(r"[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z ", l) for l in lines) \
                    or flushed[:len(lines)] != list(range(1, len(lines) + 1)):
                p.append(f"a line (a poll?) isn't stamped, or isn't flushed as it's written: {rcs} {lines[:4]} {flushed[:8]}")
            for name, bad in (("its reader gone", Broken), ("failing only on flush", FlushBroken), ("full, its reader idle", Full)):
                sys.stdout = Counting()
                fk = FakeDev()
                rcs = [run_main(["signin"], fk, stdin=io.StringIO(SECRET)), run_main(["run"], fk)]
                sys.stdout = bad()
                rcs.append(run_main(["cleanup"], fk))
                if rcs != [0, 0, 0] or not fk.deleted:
                    p.append(f"a stdout {name} stops the cleanup: {rcs}, deleted={fk.deleted}")
        except Exception as e:
            return p + [f"main() raises {type(e).__name__}: {e}"]
        finally:
            sys.stdout = real
            release.set()
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
    return p


def exit_problems(src):
    """As a script whose stdout reader has gone, a refused sign-in (a malformed secret: no request is made) still exits
    with main()'s own status 1, not Python's 120 for a stdout it couldn't flush at exit."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "podcheck.py")
        open(path, "w").write(src)
        env = {"PATH": "/usr/bin:/bin", "RUN_ID": "47865640681", "RUNNER_TEMP": d}
        pr = subprocess.Popen([sys.executable, "-I", path, "signin"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env=env)
        pr.stdout.close()  # (the reader is gone before anything is written)
        pr.stdin.write(b"not-a-secret")
        pr.stdin.close()
        try:
            rc = pr.wait(20)
        except subprocess.TimeoutExpired:
            pr.kill()
            return ["a refused sign-in into a closed stdout hangs"]
    return [] if rc == 1 else [f"a refused sign-in into a closed stdout exits {rc}, not main()'s 1"]


def driver_problems(src):
    """Every rule the driver breaks against the fake DEV."""
    p = []
    try:
        mod = load(src)
    except Exception as e:
        return [f"doesn't load: {e}"]
    # (the whole run: install passes, cleanup stops, deletes after the settle, reads 404, signs out, removes its files)
    f = FakeDev()
    res, out, sd = scenario(mod, f)
    if res != {"signin": "ok", "run": "ok", "cleanup": "ok"}:
        p.append(f"the good run doesn't pass: {res}")
    if SECRET in out or COOKIE_VALUE in out:
        p.append("the secret or the cookie is printed")
    if "install: PASS" not in out or "reads 404" not in out or "spent.total USD 0.1200" not in out or "control's ledger" not in out:
        p.append("the output lacks the install verdict, the 404 read-back or the labelled cost")
    if f.started != 1 or not f.deleted:
        p.append("not exactly one start and one delete")
    # (a quote that can't start: control's reason, the offer just outside and what a start needs are printed, nothing starts)
    q = {"offers": [], "canStart": False, "reason": "noCapacity", "requiredToStart": 250_000,
         "outside": {"offer": {"gpuType": "a100_80gb", "gpuCount": 1, "pricePerHour": {"total": 2_500_000}}, "reason": "overPrice"}}
    f = FakeDev(quote=q)
    res, out, _ = scenario(mod, f)
    if not res.get("run", "").startswith("fail") or f.started or "reason=noCapacity" not in out or "requiredToStart=USD 0.2500" not in out \
            or "outside=a100_80gb x1 at USD 2.5000/h (overPrice)" not in out:
        p.append(f"a quote without offers doesn't say why: {res} {out!r}")
    # (offers listed, but control says the start would be refused: no start, its reason printed)
    q = {"offers": [{"gpuType": "rtx_4000_ada", "gpuCount": 1, "pricePerHour": {"total": 400_000}}], "canStart": False, "reason": "allocationTooLow"}
    f = FakeDev(quote=q)
    res, out, _ = scenario(mod, f)
    if not res.get("run", "").startswith("fail") or f.started or "reason=allocationTooLow" not in out:
        p.append(f"a quote that can't start is started anyway: {res} {out!r}")
    if os.path.exists(os.path.join(sd, "cookie")) or os.path.exists(os.path.join(sd, "machine")):
        p.append("the cookie or machine file is left behind")
    paths = [c[1] for c in f.calls]
    if any(not (x.startswith("/v1/auth/") or x in ("/v1/me",) or x.startswith(f"/v1/projects/{PRJ}/") or x.startswith(f"/v1/machines/{MID}")) for x in paths):
        p.append(f"touches something other than its one machine and the class project: {paths}")
    if ("GET", f"/v1/projects/{PRJ}/machines") in [(c[0], c[1]) for c in f.calls]:
        p.append("lists machines")
    if [c for c in f.calls if c[3] and not c[1].startswith("/v1/auth/harness")]:
        p.append("the secret is sent beyond the sign-in")
    # (the cookie file, while it exists, is 0600 in a 0700 directory)
    f = FakeDev()
    res, out, sd = scenario(mod, f, steps=("signin",))
    try:
        mode = stat.S_IMODE(os.stat(os.path.join(sd, "cookie")).st_mode)
        dmode = stat.S_IMODE(os.stat(sd).st_mode)
        if mode != 0o600 or dmode != 0o700:
            p.append(f"cookie file {oct(mode)} in {oct(dmode)}")
        if open(os.path.join(sd, "cookie")).read().strip() != COOKIE_VALUE:
            p.append("the cookie file doesn't hold the session")
    except FileNotFoundError:
        p.append("no cookie file after a good sign-in")
    # (P3: an allocation above USD 1.00, or an offer that can't fit in it: refused, nothing started)
    for name, fk in [("an allocation of USD 3.00", FakeDev(allocation=3_000_000)), ("an offer of USD 1.25/h for 50 min", FakeDev(price=1_250_000))]:
        res, out, _ = scenario(mod, fk)
        if not res.get("run", "").startswith("fail") or fk.started != 0:
            p.append(f"{name}: not refused before any start ({res.get('run')}, {fk.started} started)")
    # (a start that fails: run fails, cleanup still stops and deletes it)
    fk = FakeDev(fail_start="install_failed")
    res, out, _ = scenario(mod, fk)
    if not res.get("run", "").startswith("fail") or "install_failed" not in out or res.get("cleanup") != "ok" or not fk.deleted:
        p.append(f"a failed start: {res}")
    # (an install that never ends within the plan: run fails)
    fk = FakeDev(stages=("installing",))
    res, _, _ = scenario(mod, fk)
    if not res.get("run", "").startswith("fail"):
        p.append("an install with no result doesn't fail")
    # (P4: a machine never read stopped or failed: NOT deleted, fails loudly with its id)
    fk = FakeDev(stop_states=("stopping",))
    res, out, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or fk.deleted or [c for c in fk.calls if c[0] == "DELETE"] or MID not in out:
        p.append(f"a machine never stopped: deleted, or not loud ({res.get('cleanup')})")
    # (a delete control refuses for good, or a machine still readable after its delete: fails)
    for name, fk in [("a delete answering 501", FakeDev(delete_answers=((501, "notImplemented"),))),
                     ("a machine still readable after its delete", FakeDev(after_delete=200))]:
        res, _, _ = scenario(mod, fk)
        if not res.get("cleanup", "").startswith("fail"):
            p.append(f"{name}: doesn't fail")
    # (nothing started: cleanup is a no-op that still signs out)
    fk = FakeDev(allocation=3_000_000)
    res, out, sd = scenario(mod, fk)
    if res.get("cleanup") != "ok" or ("POST", "/v1/auth/sign-out") not in [(c[0], c[1]) for c in fk.calls] or os.path.exists(os.path.join(sd, "cookie")):
        p.append("cleanup with nothing started doesn't sign out and clear the cookie")
    # (SEC's Q1: a start whose answer is lost or malformed: run fails; cleanup finds the harness's machine in its own list
    #  and retires it like a recorded one; a list it can't read fails loudly and deletes nothing)
    for name, mode in [("a start lost after it made the machine", "lost"), ("a malformed start answer", "malformed")]:
        fk = FakeDev(start_mode=mode)
        res, out, sd = scenario(mod, fk)
        if not res.get("run", "").startswith("fail") or res.get("cleanup") != "ok" or not fk.deleted or "reads 404" not in out:
            p.append(f"{name}: not retired ({res})")
        if os.path.exists(os.path.join(sd, "started")):
            p.append(f"{name}: the started marker is left behind")
    fk = FakeDev(start_mode="lost", list_status=503)
    res, out, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or [c for c in fk.calls if c[0] == "DELETE"] or "a pod may run" not in out:
        p.append(f"a lost start with an unreadable list: not loud, or deleted something ({res.get('cleanup')})")
    # (tests4 on #717 at aa5a07a: each P4 guard by its own row)
    fk = FakeDev(stop_states=("running",))
    res, _, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or fk.deleted:
        p.append("a machine still reading running after its stop: deleted, or not loud")
    fk = FakeDev(start_mode="lost", stop_states=("stopping",))
    res, _, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or fk.deleted:
        p.append("a lost start whose machine never stops: its failure swallowed")
    fk = FakeDev(start_mode="lost", stop_states=("stopping",), second=True)
    res, out, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or fk.deleted or not fk.second_deleted or MID not in res.get("cleanup", ""):
        p.append(f"a lost start with two machines, the first never stopping: the second not retired, or the first not named ({res.get('cleanup')})")
    fk = FakeDev(start_mode="lost", list_next="mch_" + "z" * 20)
    res, _, _ = scenario(mod, fk)
    if not res.get("cleanup", "").startswith("fail") or [c for c in fk.calls if c[0] == "DELETE"]:
        p.append("a paged machine list accepted (a machine on another page would be missed)")
    fk = FakeDev(start_mode="lost-before")
    res, out, _ = scenario(mod, fk)
    if res.get("cleanup") != "ok" or [c for c in fk.calls if c[0] == "DELETE"] or "none" not in out:
        p.append(f"a lost start that made nothing: {res.get('cleanup')}")
    # (sign-in: a malformed secret sends nothing; a refusal leaves no cookie)
    fk = FakeDev()
    res, _, _ = scenario(mod, fk, steps=("signin",), secret="short")
    if not res.get("signin", "").startswith("fail") or fk.calls:
        p.append("a malformed secret is sent")
    fk = FakeDev(signin_status=403)
    res, _, sd = scenario(mod, fk, steps=("signin",))
    if not res.get("signin", "").startswith("fail") or os.path.exists(os.path.join(sd, "cookie")):
        p.append("a refused sign-in passes or leaves a cookie")
    res, _, _ = scenario(mod, FakeDev(), steps=("signin",), run_id="1;rm")
    if not res.get("signin", "").startswith("fail"):
        p.append("a malformed run id is sent")
    return p


def sent_headers(m):
    """The headers the real transport puts on a request (its opener replaced by one that records and doesn't answer)."""
    seen = {}

    class Recorder:
        def open(self, req, timeout=None):
            seen.update({k.lower(): v for k, v in req.header_items()})
            raise m.urllib.error.URLError("recorded")

    real = m.urllib.request.build_opener
    m.urllib.request.build_opener = lambda *a: Recorder()
    try:
        m.http("POST", "/v1/auth/harness?run=1", body={}, auth="x")
    finally:
        m.urllib.request.build_opener = real
    return seen


def transport_problems(src):
    """The real transport against a closed local port (no network): no answer must come back as status 0. And every
    request names its own User-Agent: DEV's edge refuses urllib's default with a 403 the Worker never sees."""
    try:
        m = load(src)
        p = [] if sent_headers(m).get("user-agent", "").startswith("sbgpu-podcheck/") else ["urllib's default User-Agent sent"]
        m.ORIGIN = "https://127.0.0.1:9"
        return p + ([] if m.http("GET", "/v1/me")[0] == 0 else ["no answer isn't status 0"])
    except Exception as e:
        return [f"no answer raises {type(e).__name__}"]


wtext = open(WORKFLOW).read()
check("the workflow keeps every rule (P1, P2)", workflow_problems(wtext) == [], workflow_problems(wtext))
dsrc = open(DRIVER).read()
check("the driver keeps every rule (P2-P5)", driver_problems(dsrc) == [], driver_problems(dsrc))

# (the transport itself: never follows a redirect; sends the app's Origin)
mod = load(dsrc)
old_origin = mod.ORIGIN
mod.ORIGIN = "https://127.0.0.1:9"  # (a closed local port: connection refused, no network)
check("the transport turns no answer into status 0 (SEC's Q1c)", mod.http("GET", "/v1/me")[0] == 0)
mod.ORIGIN = old_origin
check("the transport sends its own User-Agent and the app's Origin", sent_headers(mod).get("user-agent") == "sbgpu-podcheck/1"
      and sent_headers(mod).get("origin") == "https://gpu-dev.sagebrush.space", sent_headers(mod))
check("into a closed stdout the script still exits with main()'s own status", exit_problems(dsrc) == [], exit_problems(dsrc))
check("every line (the polls too) is flushed as printed; a broken stdout never stops the cleanup", output_problems(dsrc) == [], output_problems(dsrc))
check("a refused run prints its stamped FAIL line and exits 1", refusal_problems(dsrc) == [], refusal_problems(dsrc))
check("the stamp is the clock's UTC time (two moments across UTC midnight, TZ=EST5)", stamp_problems(dsrc) == [], stamp_problems(dsrc))
check("the transport refuses redirects", mod.NoRedirect().redirect_request(None, None, 302, "", {}, "https://evil.example/") is None)
check("the origin is DEV's, fixed", mod.ORIGIN == "https://gpu-dev.sagebrush.space" and mod.PROJECT == PRJ and mod.CAP == 1_000_000)

# (main(): the summary file gets the verdicts; stdin carries the secret)
with tempfile.TemporaryDirectory() as d:
    os.environ["RUNNER_TEMP"], os.environ["GITHUB_STEP_SUMMARY"], os.environ["RUN_ID"] = d, os.path.join(d, "summary.md"), "47865640681"
    fk = FakeDev()
    rcs = [mod.main(["signin"], stdin=io.StringIO(SECRET + "\n"), transport=fk), mod.main(["run"], transport=fk), mod.main(["cleanup"], transport=fk)]
    summary = open(os.environ["GITHUB_STEP_SUMMARY"]).read()
    check("main(): exit 0 throughout, the summary carries the machine, the verdict and the labelled cost",
          rcs == [0, 0, 0] and MID in summary and "install: **PASS**" in summary and "control's ledger" in summary and SECRET not in summary,
          f"{rcs} {summary!r}")
    # (what Actions shows: every line main() prints is stamped with UTC time and flushed as it's printed)
    seen = []

    class Stdout(io.StringIO):
        def flush(self):
            seen.append(self.getvalue().count("\n"))

    buf, real = Stdout(), sys.stdout
    sys.stdout = buf
    try:
        fk = FakeDev(allocation=3_000_000)  # (refused before any poll: main() sleeps in real time)
        mod.main(["signin"], stdin=io.StringIO(SECRET), transport=fk), mod.main(["run"], transport=fk), mod.main(["cleanup"], transport=fk)
    finally:
        sys.stdout = real
    lines = buf.getvalue().splitlines()
    check("main(): every output line is stamped (HH:MM:SSZ) and flushed at once; a refusal prints its FAIL line",
          len(lines) >= 3 and all(re.match(r"[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z ", l) for l in lines) and seen[:len(lines)] == list(range(1, len(lines) + 1))
          and any(l[10:].startswith("podcheck: FAIL: allocation:") for l in lines),
          f"{lines[:3]} {seen[:5]}")
    fk = FakeDev(allocation=3_000_000)
    rcs = [mod.main(["signin"], stdin=io.StringIO(SECRET), transport=fk), mod.main(["run"], transport=fk), mod.main(["cleanup"], transport=fk)]
    check("main(): a refused run exits 1, its cleanup 0", rcs == [0, 1, 0], str(rcs))
    check("main(): an unknown command exits 2", mod.main(["delete-everything"]) == 2)
    for k in ("RUNNER_TEMP", "GITHUB_STEP_SUMMARY", "RUN_ID"):
        del os.environ[k]

# (each rule's mutant must be refused)
WMUT = [
    ("a pull_request trigger", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n")),
    ("a schedule", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  schedule:\n    - cron: '0 * * * *'\n")),
    ("an input", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs:\n      x:\n        default: ''\n")),
    ("no main-only if", lambda t: t.replace("    if: github.ref == 'refs/heads/main'\n", "")),
    ("another environment", lambda t: t.replace("environment: dev-rehearsal", "environment: dev")),
    ("write permissions", lambda t: t.replace("  contents: read\n", "  contents: write\n")),
    ("a cancelling group", lambda t: t.replace("cancel-in-progress: false", "cancel-in-progress: true")),
    ("an unpinned checkout", lambda t: t.replace("actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4", "actions/checkout@v4")),
    ("persisted credentials", lambda t: t.replace("persist-credentials: false", "persist-credentials: true")),
    ("the secret at job level", lambda t: t.replace("    environment: dev-rehearsal\n", "    environment: dev-rehearsal\n    env:\n      S: ${{ secrets.HARNESS_SECRET }}\n")),
    ("the secret in argv", lambda t: t.replace("printf '%s' \"$HARNESS_SECRET\" | python3 -I scripts/podcheck.py signin", "python3 -I scripts/podcheck.py signin \"$HARNESS_SECRET\"")),
    ("cleanup not always()", lambda t: t.replace("        if: always()\n", "")),
]
for name, m in WMUT:
    mt = m(wtext)
    check(f"workflow mutant refused: {name}", mt != wtext and workflow_problems(mt) != [], "unchanged" if mt == wtext else "accepted")
DMUT = [
    ("no allocation check", "        if not isinstance(amount, int) or amount > CAP:", "        if not isinstance(amount, int):"),
    ("no price fit check", "price * BILLED_MINUTES > CAP * 60", "price * BILLED_MINUTES > CAP * 6000"),
    ("no maxPricePerHour", '"maxPricePerHour": price}', '"maxPricePerHour": price * 10}'),
    ("delete after a stop that never came", '                raise Fail(f"cleanup: machine {mid} NOT confirmed stopped', '                break\n                raise Fail(f"cleanup: machine {mid} NOT confirmed stopped'),
    ("no 404 read-back", "        if status != 404:", "        if False:"),
    ("no wait through control's settle (a 409 taken as final)", "            if status != 409 or self.code(j) != \"invalidState\" or self.clock() >= deadline:", "            if True:"),
    ("the cookie file world-readable", "os.O_NOFOLLOW, 0o600)", "os.O_NOFOLLOW, 0o644)"),
    ("the cookie printed", '        self._write("cookie", m.group(1))', '        self.out(m.group(1))\n        self._write("cookie", m.group(1))'),
    ("files left behind", '            for name in ("cookie", "machine", "started"):', '            for name in ():'),
    ("no sign-out", '                status, _, _ = self.call("POST", "/v1/auth/sign-out", {})', '                status = 0'),
    ("a failed start passes", '                raise Fail(f"install: FAIL, the start failed', '                return\n                raise Fail(f"install: FAIL, the start failed'),
    ("no started marker (a lost start forgotten)", '        self._write("started", "1")\n', ''),
    ("a lost start's machines left alone", '            elif self._read("started"):', '            elif False:'),
    ("no answer raised, not status 0", "    except (urllib.error.URLError, TimeoutError, OSError):\n", "    except ZeroDivisionError:\n"),
    ('the stop wait accepts running', 'm.get("state") in ("stopped", "failed"):', 'm.get("state") in ("stopped", "failed", "running"):'),
    ("a lost start's failures swallowed", '                if problems:\n                    raise Fail("; ".join(problems))', '                if False:\n                    raise Fail("; ".join(problems))'),
    ('retirement stops at the first failure', '                    except Fail as e:\n                        problems.append(str(e))', '                    except Fail as e:\n                        problems.append(str(e))\n                        break'),
    ('a paged list accepted', ' or (page or {}).get("next"):', ':'),
    ("urllib's default User-Agent (refused at DEV's edge)", '    req.add_header("user-agent", USER_AGENT)\n', ''),
    ("a can't-start quote started", ' or (quote or {}).get("canStart") is False:', ':'),
    ("no reason printed", '{len(offers)} offer(s){self.why(quote)}")', '{len(offers)} offer(s)")'),
    ("a frozen stamp", "time.gmtime(_now())", "time.gmtime(0)"),
    ("local time labelled UTC", "time.gmtime(_now())", "time.localtime(_now())"),
    ("no FAIL line printed", '        say(f"podcheck: FAIL: {e}")\n', '        pass\n'),
    ("say() writes inline (a full pipe blocks the cleanup)", "    _lines.put(f\"{time.strftime('%H:%M:%SZ', time.gmtime(_now()))} {line}\")\n", "    print(f\"{time.strftime('%H:%M:%SZ', time.gmtime(_now()))} {line}\", flush=True)\n    return\n"),
    ("main() returns before the log is written", "    drain(DRAIN_S)\n    return rc\n", "    return rc\n"),
    ("the interpreter's exit flush decides the status", "    os._exit(main(sys.argv[1:]))\n", "    sys.exit(main(sys.argv[1:]))\n"),
    ("polls left buffered", "            print(line, flush=True)\n", "            print(line, flush=\"machine: state=\" not in line)\n"),
    ("polls unstamped", "    _lines.put(f\"{time.strftime('%H:%M:%SZ', time.gmtime(_now()))} {line}\")\n", "    _lines.put(line if line.startswith(\"machine: state=\") else f\"{time.strftime('%H:%M:%SZ', time.gmtime(_now()))} {line}\")\n"),
    ("the secret checked loosely", 'SECRET_RE = re.compile(r"[A-Za-z0-9_-]{43,128}")', 'SECRET_RE = re.compile(r".+")'),
]
for name, old, new in DMUT:
    if dsrc.count(old) != 1:
        check(f"driver mutant applies: {name}", False, f"anchor found {dsrc.count(old)} times")
        continue
    mt = dsrc.replace(old, new)
    check(f"driver mutant refused: {name}", driver_problems(mt) + transport_problems(mt) + stamp_problems(mt) + refusal_problems(mt) + output_problems(mt) + exit_problems(mt) != [], "accepted")

print(f"test-rehearsal-podcheck: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
