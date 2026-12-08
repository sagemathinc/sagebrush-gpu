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
import json, os, stat, sys, tempfile, urllib.error, urllib.request

WATCHED = ("hold", "hold-ended", "agent-silent", "heartbeat-lost")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect: urllib would copy the Authorization header to the Location host (any host, even plain
    http), so a 3xx is an error here, never followed (SEC's C1 on #285)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# No proxy, whatever the environment says: a proxy would get the Authorization header (Codex r2 3 on #285).
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


class Fail(Exception):
    """A refusal or a failure: its message to stderr, exit 4 (never a traceback)."""


#: Pages a run reads at most (a backlog is caught up within the run, so a new hold is printed at once).
# (every request names this script: Cloudflare in front of control refuses urllib's default "Python-urllib/x.y" with
# its own 403, error code 1010, before control sees it; fixed and non-secret)
USER_AGENT = "sbgpu-alerts-watch/1"
MAX_PAGES = 25


def read_token(path):
    try:
        st = os.lstat(path)
    except OSError:
        raise Fail("the token file can't be read")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise Fail("the token file is a symlink or not a regular file: refused")
    if st.st_uid != os.getuid():
        raise Fail("the token file belongs to another user: refused")
    if stat.S_IMODE(st.st_mode) & 0o077:
        raise Fail("the token file is readable by others: refused (chmod 600 it)")
    tok = open(path).read().strip()
    if len(tok) != 43 or not all(c.isalnum() or c in "-_" for c in tok):
        raise Fail("the token file doesn't hold a reader token")
    return tok


def read_since(path):
    try:
        v = json.load(open(path)).get("next", 0)
    except FileNotFoundError:
        return 0
    except (OSError, ValueError, AttributeError):
        raise Fail("the state file is malformed")
    if not isinstance(v, int) or v < 0:
        raise Fail("the state file is malformed")
    return v


def write_since(path, n):
    # (a temporary file of our own, made new under a random name (0600, O_EXCL): never a fixed name beside the state,
    # which could be someone else's file; Codex 3 on #285)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), prefix="." + os.path.basename(path) + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump({"next": n}, f)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


#: A full page (control's STAFF_ALERTS_PAGE): a shorter one is the last.
PAGE = 100


def valid_page(body, since):
    """The page's alerts and next cursor, or None when the answer isn't a well-formed page after `since`: alerts are
    objects with increasing ids above `since`, and `next` is the last id (or `since` for an empty page)."""
    if not isinstance(body, dict):
        return None
    alerts, nxt = body.get("alerts"), body.get("next")
    if not isinstance(alerts, list) or not isinstance(nxt, int) or isinstance(nxt, bool) or len(alerts) > PAGE:
        return None
    last = since
    for a in alerts:
        if not isinstance(a, dict) or not isinstance(a.get("id"), int) or a["id"] <= last or not isinstance(a.get("kind"), str):
            return None
        last = a["id"]
    if nxt != last:
        return None
    return alerts, nxt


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
    try:
        tok = read_token(token_file)
        since = read_since(state_file)
    except Fail as e:
        print(f"alerts-watch: {e}", file=sys.stderr)
        return 4
    lines, cursor = [], since
    for _ in range(MAX_PAGES):
        req = urllib.request.Request(f"{base.rstrip('/')}/v1/staff/alerts?since={cursor}", headers={"authorization": f"Bearer {tok}", "user-agent": USER_AGENT})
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
        page = valid_page(body, cursor)
        if page is None:
            print("alerts-watch: an unexpected answer", file=sys.stderr)
            return 4
        alerts, nxt = page
        lines += [line(a) for a in alerts if a["kind"] in WATCHED]
        cursor = nxt
        if len(alerts) < PAGE:
            break
    # (the lines delivered first; the cursor moves only once they were, so a closed pipe loses nothing: Codex 7 on #285)
    try:
        for l in lines:
            sys.stdout.write(l + "\n")
        sys.stdout.flush()
    except OSError:
        # (out at once: the interpreter's exit would flush the same buffer again and fail with its own code)
        sys.stderr.write("alerts-watch: the output couldn't be delivered; the cursor is kept\n")
        sys.stderr.flush()
        os._exit(4)
    try:
        write_since(state_file, cursor)
    except OSError:
        print("alerts-watch: the state file can't be written", file=sys.stderr)
        return 4
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
