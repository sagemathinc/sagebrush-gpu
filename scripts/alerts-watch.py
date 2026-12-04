#!/usr/bin/env python3
"""One poll of control's alerts (GET /v1/staff/alerts) with the alerts-reader token.

    python3 -I scripts/alerts-watch.py BASE_URL TOKEN_FILE STATE_FILE

Prints one line per new alert of a watched kind (a final-save hold, a hold ended, an agent gone silent, a pod ended
at its grace's end), ids only, oldest first, and moves the cursor in STATE_FILE (0600) past what it read. The token is
read from TOKEN_FILE (written by scripts/alerts-reader-token.sh) and sent only in the Authorization header; it is never
printed, logged or passed as an argument. Exit codes: 0 read (lines or none), 2 refused (401: a wrong or unset
token), 3 rate-limited (429), 4 any other failure (a redirect included: never followed, as it would carry the token). Run it every minute (a cron, or an agent's watcher) and pass its
lines on to a person.
"""
import json, os, stat, sys, urllib.error, urllib.request

WATCHED = ("hold", "hold-ended", "agent-silent", "heartbeat-lost")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect: urllib would copy the Authorization header to the Location host (any host, even plain
    http), so a 3xx is an error here, never followed (SEC's C1 on #285)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def read_token(path):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise SystemExit("alerts-watch: the token file is a symlink or not a regular file: refused")
    if st.st_uid != os.getuid():
        raise SystemExit("alerts-watch: the token file belongs to another user: refused")
    if stat.S_IMODE(st.st_mode) & 0o077:
        raise SystemExit("alerts-watch: the token file is readable by others: refused (chmod 600 it)")
    tok = open(path).read().strip()
    if len(tok) != 43 or not all(c.isalnum() or c in "-_" for c in tok):
        raise SystemExit("alerts-watch: the token file doesn't hold a reader token")
    return tok


def read_since(path):
    try:
        v = json.load(open(path)).get("next", 0)
    except FileNotFoundError:
        return 0
    if not isinstance(v, int) or v < 0:
        raise SystemExit("alerts-watch: the state file is malformed")
    return v


def write_since(path, n):
    tmp = path + ".tmp"
    try:
        os.unlink(tmp)  # (a leftover of an interrupted write: ours to replace)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"next": n}, f)
    os.replace(tmp, path)


def line(a):
    parts = [f"alert {a['kind']}", f"at {a['at']}"]
    if a.get("machineId"):
        parts.append(f"machine {a['machineId']}/{a.get('incarnation')}")
    if a.get("memberId"):
        parts.append(f"member {a['memberId']}")
    if a.get("until"):
        parts.append(f"until {a['until']}")
    return " ".join(parts)


def main(argv):
    if len(argv) != 3:
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        return 4
    base, token_file, state_file = argv
    if not (base.startswith("https://") or base.startswith("http://127.0.0.1:")):
        print("alerts-watch: BASE_URL must be https (or loopback, for tests)", file=sys.stderr)
        return 4
    tok = read_token(token_file)
    since = read_since(state_file)
    req = urllib.request.Request(f"{base.rstrip('/')}/v1/staff/alerts?since={since}", headers={"authorization": f"Bearer {tok}"})
    try:
        with OPENER.open(req, timeout=30) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            print("alerts-watch: refused (401): the token is wrong or unset; re-run scripts/alerts-reader-token.sh", file=sys.stderr)
            return 2
        if e.code == 429:
            print("alerts-watch: rate-limited (429); next minute", file=sys.stderr)
            return 3
        print(f"alerts-watch: HTTP {e.code}", file=sys.stderr)
        return 4
    except (urllib.error.URLError, OSError, ValueError) as e:
        print(f"alerts-watch: read failed ({type(e).__name__})", file=sys.stderr)
        return 4
    alerts, nxt = body.get("alerts"), body.get("next")
    if not isinstance(alerts, list) or not isinstance(nxt, int) or nxt < since:
        print("alerts-watch: an unexpected answer", file=sys.stderr)
        return 4
    for a in alerts:
        if a.get("kind") in WATCHED:
            print(line(a))
    write_since(state_file, nxt)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
