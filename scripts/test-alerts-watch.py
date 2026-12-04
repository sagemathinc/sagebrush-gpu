#!/usr/bin/env python3
"""Rows for scripts/alerts-watch.py against a local stub of GET /v1/staff/alerts."""
import http.server, json, os, subprocess, sys, tempfile, threading

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "alerts-watch.py")
TOKEN = "t" * 43
fails = 0
seen = []  # (path, authorization)
answer = {"status": 200, "body": {}, "location": None}
stolen = []  # requests the redirect's target received


def check(name, cond, detail=""):
    global fails
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f" {detail}"))
    fails += 0 if cond else 1


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get("authorization")))
        b = json.dumps(answer["body"]).encode()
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


def run(tok_file, state, base=BASE):
    r = subprocess.run([sys.executable, "-I", SCRIPT, base, tok_file, state], capture_output=True, text=True)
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

    # a redirect, wherever to: never followed, the token never sent there (SEC's C1 on #285)
    for code in (301, 302, 303, 307, 308):
        answer.update(status=code, body={}, location=f"http://localhost:{thief.server_port}/stolen")
        r = run(tok, state)
        check(f"a {code} redirect: exit 4, never followed, the cursor kept", r.returncode == 4 and stolen == [] and json.load(open(state)) == {"next": 3}, f"{r.returncode} {stolen}")
    answer.update(location=None)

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
