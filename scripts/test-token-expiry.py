#!/usr/bin/env python3
"""The saved DEV deploy token's expiry rule in scripts/dev-deploy.sh, run on a fixed clock (no network, no token).

The check's own Python is extracted from dev-deploy.sh (between `import datetime as d` and its print) and run with a
stub `datetime` module whose now() is fixed, so the boundary is exact: an expiry exactly 400 days out is accepted,
one microsecond more is refused, and none, a past one, an inactive or a failed verify are refused (#234)."""
import datetime as real
import io, os, re, sys, types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read()
m = re.search(r"^(import datetime as d, json, sys\n.*?too-long\"\))", SRC, re.M | re.S)
assert m, "the expiry check's Python wasn't found in dev-deploy.sh"
CHECK = m.group(1)
NOW = real.datetime(2026, 12, 3, 4, 0, 0, tzinfo=real.timezone.utc)


def verdict(body):
    class FixedDT(real.datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW
    stub = types.ModuleType("datetime")
    stub.datetime, stub.timedelta, stub.timezone = FixedDT, real.timedelta, real.timezone
    saved, out = sys.modules.get("datetime"), io.StringIO()
    sys.modules["datetime"] = stub
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin, sys.stdout = io.StringIO(body), out
    try:
        exec(compile(CHECK, "dev-deploy.sh:expiry", "exec"), {"__name__": "check"})
    except SystemExit:
        pass
    finally:
        sys.stdin, sys.stdout = old_in, old_out
        if saved is not None:
            sys.modules["datetime"] = saved
    return out.getvalue().strip()


def active(expires):
    e = "null" if expires is None else '"' + expires.isoformat().replace("+00:00", "Z") + '"'
    return '{"success":true,"result":{"status":"active","expires_on":%s}}' % e


ROWS = [
    ("exactly 400 days", active(NOW + real.timedelta(days=400)), "ok"),
    ("400 days and 1 microsecond", active(NOW + real.timedelta(days=400, microseconds=1)), "too-long"),
    ("365.16 days (the real token)", active(NOW + real.timedelta(days=365.16)), "ok"),
    ("1 second", active(NOW + real.timedelta(seconds=1)), "ok"),
    ("now (no time left)", active(NOW), "expired"),
    ("1 day ago", active(NOW - real.timedelta(days=1)), "expired"),
    ("no expiry", active(None), "no-expiry"),
    ("inactive", '{"success":true,"result":{"status":"disabled","expires_on":null}}', "inactive"),
    ("success false", '{"success":false,"result":{"status":"active"}}', "inactive"),
]


def main():
    fails = [f"{name}: got {got!r}, wanted {want!r}" for name, body, want in ROWS if (got := verdict(body)) != want]
    for f in fails:
        print("FAIL", f)
    print(f"test-token-expiry: {'FAIL' if fails else 'ok'} ({len(ROWS)} rows)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
