#!/usr/bin/env python3
"""Rows for scripts/alerts-reader-token.sh, with a stub wrangler on PATH (no Cloudflare call is ever made)."""
import hashlib, os, stat, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "alerts-reader-token.sh")
STUB = """#!/usr/bin/env python3
import json, os, sys
d = os.environ["STUB_DIR"]
data = sys.stdin.read()
with open(os.path.join(d, "calls.jsonl"), "a") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "stdin": data, "cwd": os.getcwd()}) + "\\n")
sys.exit(int(os.environ.get("STUB_RC", "0")))
"""
fails = 0

def check(name, cond, detail=""):
    global fails
    if not cond:
        fails += 1
        print(f"FAIL {name} {detail}")
    else:
        print(f"ok   {name}")

def run(args, stub_rc=0, cwd=None):
    with tempfile.TemporaryDirectory() as stubdir:
        bin_ = os.path.join(stubdir, "bin")
        os.mkdir(bin_)
        p = os.path.join(bin_, "wrangler")
        open(p, "w").write(STUB)
        os.chmod(p, 0o755)
        env = {"PATH": bin_ + ":/usr/bin:/bin", "STUB_DIR": stubdir, "STUB_RC": str(stub_rc), "HOME": stubdir}
        r = subprocess.run(["bash", SCRIPT, *args], capture_output=True, text=True, env=env, cwd=cwd)
        calls_path = os.path.join(stubdir, "calls.jsonl")
        import json
        calls = [json.loads(l) for l in open(calls_path)] if os.path.exists(calls_path) else []
        return r, calls

def private_dir(root):
    d = os.path.join(root, "private")
    os.mkdir(d, 0o700)
    return d

with tempfile.TemporaryDirectory() as root:
    os.chmod(root, 0o700)
    d = private_dir(root)
    out = os.path.join(d, "reader.token")

    # dev: the secret gets the token's sha256 on stdin, the file the token, 0600; the token is never printed or an argument
    r, calls = run(["dev", out])
    tok = open(out).read() if os.path.exists(out) else ""
    check("dev: succeeds", r.returncode == 0, r.stderr)
    check("dev: the token file is 43 base64url chars and a newline", len(tok) == 44 and tok.endswith("\n") and all(c.isalnum() or c in "-_" for c in tok[:-1]), repr(tok[:5]))
    check("dev: mode 0600", stat.S_IMODE(os.stat(out).st_mode) == 0o600)
    check("dev: one wrangler call, secret put ALERTS_READER_SHA256 --config wrangler.json, no --env", len(calls) == 1 and calls[0]["argv"] == ["secret", "put", "ALERTS_READER_SHA256", "--config", "wrangler.json"], str(calls))
    check("dev: wrangler runs in packages/control", calls and calls[0]["cwd"].endswith("/packages/control"))
    check("dev: the secret is the token's sha256", calls and calls[0]["stdin"] == hashlib.sha256(tok[:-1].encode()).hexdigest())
    check("dev: the token never in stdout, stderr or any argument", tok[:-1] not in r.stdout + r.stderr and all(tok[:-1] not in " ".join(c["argv"]) for c in calls))
    check("dev: no temporary file left", sorted(os.listdir(d)) == ["reader.token"], str(os.listdir(d)))

    # an existing file: refused without --rotate (wrangler never called); replaced with it, a new token
    r2, calls2 = run(["dev", out])
    check("existing: refused without --rotate", r2.returncode != 0 and calls2 == [] and open(out).read() == tok, r2.stderr)
    r3, calls3 = run(["dev", out, "--rotate"])
    check("existing: --rotate replaces it with a new token", r3.returncode == 0 and len(calls3) == 1 and open(out).read() != tok, r3.stderr)
    r4, calls4 = run(["dev", out, "--force"])
    check("a third argument other than --rotate: refused", r4.returncode != 0 and calls4 == [])

    # prod: --env prod
    outp = os.path.join(d, "prod.token")
    r, calls = run(["prod", outp])
    check("prod: --env prod", r.returncode == 0 and calls and calls[0]["argv"][-2:] == ["--env", "prod"], str(calls))

    # wrangler fails: no token file, nothing left behind
    outf = os.path.join(d, "failed.token")
    before = sorted(os.listdir(d))
    r, calls = run(["dev", outf], stub_rc=1)
    check("wrangler fails: nonzero, no file written, nothing left", r.returncode != 0 and not os.path.exists(outf) and sorted(os.listdir(d)) == before, r.stderr)

    # refusals, wrangler never called
    link = os.path.join(d, "link.token")
    os.symlink(os.path.join(d, "elsewhere"), link)
    open_dir = os.path.join(root, "open")
    os.mkdir(open_dir, 0o755)
    os.chmod(open_dir, 0o755)
    linkdir = os.path.join(root, "linkdir")
    os.symlink(d, linkdir)
    repo = os.path.join(root, "repo")
    os.mkdir(repo, 0o700)
    subprocess.run(["git", "init", "-q", repo], check=True)
    for name, args in [
        ("a symlink", ["dev", link]),
        ("a directory others can read", ["dev", os.path.join(open_dir, "t")]),
        ("inside a git work tree", ["dev", os.path.join(repo, "t")]),
        ("a relative path", ["dev", "t.token"]),
        ("a missing directory", ["dev", os.path.join(root, "nope", "t")]),
        ("an unknown environment", ["staging", os.path.join(d, "s.token")]),
        ("no OUTFILE", ["dev"]),
        ("extra arguments", ["dev", os.path.join(d, "x.token"), "--rotate", "more"]),
        ("--rotate onto a directory", ["dev", d, "--rotate"]),
        ("a symlinked directory", ["dev", os.path.join(linkdir, "t")]),
    ]:
        r, calls = run(args, cwd=root)
        check(f"refused: {name}", r.returncode != 0 and calls == [], r.stderr)
    check("refused: nothing written into the open directory or the repo", os.listdir(open_dir) == [] and not os.path.exists(os.path.join(repo, "t")))

print(f"test-alerts-reader-token: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
