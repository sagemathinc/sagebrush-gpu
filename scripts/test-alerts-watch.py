#!/usr/bin/env python3
"""Rows for scripts/alerts-watch.py against a local stub of GET /v1/staff/alerts."""
import http.server, json, os, subprocess, sys, tempfile, threading

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "alerts-watch.py")
TOKEN = "t" * 43
fails = 0
seen = []  # (path, authorization)
agents = []  # (each request's User-Agent)
answer = {"status": 200, "body": {}, "location": None}
stolen = []  # requests the redirect's target received


def check(name, cond, detail=""):
    global fails
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f" {detail}"))
    fails += 0 if cond else 1


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get("authorization")))
        agents.append(self.headers.get("user-agent"))
        body = answer["body"](self.path) if callable(answer["body"]) else answer["body"]
        b = json.dumps(body).encode()
        self.send_response(answer["status"])
        if answer["location"]:
            self.send_header("location", answer["location"])
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()


class Thief(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        stolen.append((self.path, self.headers.get("authorization")))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *a):
        pass


thief = http.server.HTTPServer(("127.0.0.1", 0), Thief)
threading.Thread(target=thief.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{srv.server_port}"

A = lambda i, kind, **k: {"id": i, "at": "2027-02-01T09:00:00.000Z", "kind": kind, "machineId": k.get("m"), "incarnation": k.get("inc"), "memberId": k.get("mbr"), "until": k.get("until")}
M = "mch_" + "a" * 20


def run(tok_file, state, base=BASE, stdout=None, env=None):
    if stdout is not None:
        r = subprocess.run([sys.executable, "-I", SCRIPT, base, tok_file, state], stdout=stdout, stderr=subprocess.PIPE, text=True)
        return r
    r = subprocess.run([sys.executable, "-I", SCRIPT, base, tok_file, state], capture_output=True, text=True, env=env)
    return r


with tempfile.TemporaryDirectory() as d:
    os.chmod(d, 0o700)
    tok = os.path.join(d, "reader.token")
    fd = os.open(tok, os.O_WRONLY | os.O_CREAT, 0o600)
    os.write(fd, (TOKEN + "\n").encode())
    os.close(fd)
    state = os.path.join(d, "state.json")

    answer.update(status=200, body={"alerts": [A(1, "hold", m=M, inc=3, mbr="mbr_" + "b" * 20, until="2027-02-01T10:00:00.000Z"), A(2, "other"), A(3, "heartbeat-lost", m=M, inc=3)], "next": 3})
    r = run(tok, state)
    check("first read: exit 0", r.returncode == 0, r.stderr)
    check("first read: the cursor starts at 0", seen[-1][0] == "/v1/staff/alerts?since=0", seen[-1][0])
    check("the token goes only in the Authorization header", seen[-1][1] == f"Bearer {TOKEN}")
    # (Cloudflare refuses urllib's default "Python-urllib/x.y" with 1010 before control sees it: the script names itself)
    check("every request carries the script's own User-Agent, never urllib's default", agents and all(a == "sbgpu-alerts-watch/1" for a in agents), str(agents))
    check("the watched kinds printed, ids only, oldest first; other skipped", r.stdout.splitlines() == [
        f"alert hold at 2027-02-01T09:00:00.000Z machine {M}/3 member mbr_{'b' * 20} until 2027-02-01T10:00:00.000Z",
        f"alert heartbeat-lost at 2027-02-01T09:00:00.000Z machine {M}/3",
    ], r.stdout)
    check("the token never printed", TOKEN not in r.stdout + r.stderr)
    check("the cursor saved, 0600", json.load(open(state)) == {"next": 3} and (os.stat(state).st_mode & 0o777) == 0o600)

    answer.update(status=200, body={"alerts": [], "next": 3})
    r = run(tok, state)
    check("next read: from the saved cursor, nothing new, no output", seen[-1][0] == "/v1/staff/alerts?since=3" and r.returncode == 0 and r.stdout == "")

    for status, rc in [(401, 2), (429, 3), (500, 4)]:
        answer.update(status=status, body={"error": {"code": "x"}})
        r = run(tok, state)
        check(f"HTTP {status}: exit {rc}, the cursor kept", r.returncode == rc and json.load(open(state)) == {"next": 3}, f"{r.returncode} {r.stderr}")

    answer.update(status=200, body={"alerts": [], "next": 1})
    r = run(tok, state)
    check("a cursor going back: refused, kept", r.returncode == 4 and json.load(open(state)) == {"next": 3})
    # (Codex 9 on #285) an empty page claiming a new cursor; a null alert; ids not above the cursor: refused, kept
    for name, body in [("an empty page claiming a new cursor", {"alerts": [], "next": 12}), ("a null alert", {"alerts": [None], "next": 4}),
                       ("an id not above the cursor", {"alerts": [A(3, "hold")], "next": 3})]:
        answer.update(status=200, body=body)
        r = run(tok, state)
        check(f"{name}: exit 4, the cursor kept, no traceback", r.returncode == 4 and json.load(open(state)) == {"next": 3} and "Traceback" not in r.stderr, r.stderr)
    # (Codex 7) output that can't be delivered: the cursor stays, so the hold comes again
    answer.update(status=200, body={"alerts": [A(13, "hold", m=M, inc=1)], "next": 13})
    with open("/dev/full", "w") as full:
        r = run(tok, state, stdout=full)
    check("undeliverable output: exit 4, the cursor kept", r.returncode == 4 and json.load(open(state)) == {"next": 3}, f"{r.returncode} {r.stderr}")
    # (Codex 8) a backlog: a page of 100 others, then a hold: printed in the same run
    def pages(path):
        since = int(path.split("since=")[1])
        if since < 103:
            return {"alerts": [A(i, "other") for i in range(since + 1, since + 101)], "next": since + 100}
        return {"alerts": [A(since + 1, "hold", m=M, inc=1)], "next": since + 1}
    answer.update(status=200, body=pages)
    r = run(tok, state)
    check("a backlog: the hold behind 100 others printed in the same run", r.returncode == 0 and r.stdout.count("alert hold") == 1 and json.load(open(state)) == {"next": 104}, f"{r.stdout} {r.stderr}")
    # (Codex 9) a leftover temporary cursor file that others can read: the state still 0600
    open(state + ".tmp", "w").write("{}")
    os.chmod(state + ".tmp", 0o644)
    answer.update(status=200, body={"alerts": [], "next": json.load(open(state))["next"]})
    r = run(tok, state)
    check("a file named like a temp file beside the state: left as it is; the state written 0600", r.returncode == 0 and (os.stat(state).st_mode & 0o777) == 0o600 and os.path.exists(state + ".tmp") and open(state + ".tmp").read() == "{}", r.stderr)
    check("no temporary file of the watcher's left behind", not [n for n in os.listdir(d) if n.startswith(".state.json.")], str(os.listdir(d)))
    # (Codex 9) a missing token file: exit 4, no traceback
    r = run(os.path.join(d, "missing.token"), state)
    check("a missing token file: exit 4, no traceback", r.returncode == 4 and "Traceback" not in r.stderr, r.stderr)

    # a redirect, wherever to: never followed, the token never sent there (SEC's C1 on #285)
    kept = json.load(open(state))
    for code in (301, 302, 303, 307, 308):
        answer.update(status=code, body={}, location=f"http://localhost:{thief.server_port}/stolen")
        r = run(tok, state)
        check(f"a {code} redirect: exit 4, never followed, the cursor kept", r.returncode == 4 and stolen == [] and json.load(open(state)) == kept, f"{r.returncode} {stolen}")
    answer.update(location=None)

    # a proxy in the environment: never used, the token never sent to it (Codex r2 3 on #285)
    answer.update(status=200, body={"alerts": [], "next": kept["next"]})
    n = len(seen)
    proxy = f"http://127.0.0.1:{thief.server_port}"
    penv = {k: v for k, v in os.environ.items() if k.lower() not in ("no_proxy",)}
    penv.update(http_proxy=proxy, HTTP_PROXY=proxy, https_proxy=proxy, HTTPS_PROXY=proxy, all_proxy=proxy, ALL_PROXY=proxy)
    r = run(tok, state, env=penv)
    check("a proxy configured: never used, the feed read directly", r.returncode == 0 and stolen == [] and len(seen) == n + 1 and seen[-1][1] == f"Bearer {TOKEN}", f"{r.returncode} {stolen} {r.stderr}")

    os.chmod(tok, 0o644)
    n = len(seen)
    r = run(tok, state)
    check("a token file others can read: refused before any request", r.returncode != 0 and len(seen) == n, r.stderr)
    os.chmod(tok, 0o600)
    # (a real plain-http server, reachable as localhost: refused before any request, SEC's N3)
    r = run(tok, state, base=f"http://localhost:{srv.server_port}")
    check("a plain-http base (not the loopback literal): refused before any request", r.returncode == 4 and len(seen) == n, r.stderr)
    link = os.path.join(d, "link.token")
    os.symlink(tok, link)
    r = run(link, state)
    check("a symlinked token file: refused before any request", r.returncode != 0 and len(seen) == n, r.stderr)

srv.shutdown()
thief.shutdown()
print(f"test-alerts-watch: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
