#!/usr/bin/env python3
"""The rehearsal sign-in workflow's own checks (run by scripts/check.sh, no network, no credentials): sec2's E3
conditions for .github/workflows/rehearsal-signin.yml, the one workflow besides the DEV deploy that reads a harness
secret (the dev-rehearsal environment's).

1. The file, read line by line (it keeps the plain shape these rules expect):
   - triggers: workflow_dispatch only, with no inputs; nothing for pull requests, pushes, schedules or other workflows;
   - the job runs only on main (if: github.ref == 'refs/heads/main'), in the dev-rehearsal environment, with
     permissions: {} at workflow level and none anywhere else, GitHub-hosted, with a timeout;
   - no actions at all (no uses:), so nothing else runs beside the secret;
   - the secret appears once, in the one step's env, and no ${{ }} expression is inside the run: script;
   - no set -x, and curl is never verbose or told to include headers in its output.
2. The step's script, run as Actions runs it (bash -eo pipefail) against a stub curl: the secret reaches curl on its
   stdin only (never in argv), the output is the status line alone, 200 passes, and 403, a failed request, an empty
   secret or a malformed run id each fail.
Each rule's mutant is applied to the file's text and must be refused.
"""
import os, re, stat, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "rehearsal-signin.yml")
SECRET_REF = "${{ secrets.HARNESS_SECRET }}"
URL = "https://gpu-dev.sagebrush.space/v1/auth/harness?run="

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else f": {detail}"))
    if not ok:
        fails += 1


def code(text):
    """The non-blank, non-comment lines, with their indent."""
    out = []
    for raw in text.splitlines():
        s = raw.strip()
        if s and not s.startswith("#"):
            out.append((len(raw) - len(raw.lstrip(" ")), s))
    return out


def run_block(text):
    """The one step's run: script (the lines indented under `run: |`), or None."""
    lines = text.splitlines()
    for i, raw in enumerate(lines):
        if raw.strip() == "run: |":
            ind = len(raw) - len(raw.lstrip(" "))
            body = []
            for r in lines[i + 1:]:
                if r.strip() and len(r) - len(r.lstrip(" ")) <= ind:
                    break
                body.append(r[ind + 2:] if len(r) > ind + 2 else "")
            return "\n".join(body).rstrip("\n") + "\n"
    return None


def problems(text):
    """Every rule the file breaks (empty when it keeps them all)."""
    p = []
    c = code(text)
    top = [s for ind, s in c if ind == 0]
    if top != ["name: rehearsal-signin", "on:", "permissions: {}", "jobs:"]:
        p.append(f"top-level keys are not exactly name, on, permissions: {{}}, jobs: {top}")
    # (the trigger block: workflow_dispatch alone, with nothing under it)
    try:
        i = [s for _, s in c].index("on:")
        trig = []
        for ind, s in c[i + 1:]:
            if ind == 0:
                break
            trig.append((ind, s))
        if trig != [(2, "workflow_dispatch:")]:
            p.append(f"triggers are not workflow_dispatch alone, without inputs: {trig}")
    except ValueError:
        p.append("no on: block")
    for bad in ("pull_request", "pull_request_target", "schedule", "push:", "workflow_run", "workflow_call", "inputs:"):
        if any(bad in s for _, s in c):
            p.append(f"{bad} appears")
    if sum(1 for _, s in c if s.startswith("permissions:")) != 1:
        p.append("permissions set more than once, or not at all")
    if [s for _, s in c if s.startswith("if:")] != ["if: github.ref == 'refs/heads/main'"]:
        p.append("the job isn't limited to main by exactly if: github.ref == 'refs/heads/main'")
    if [s for _, s in c if s.startswith("environment:")] != ["environment: dev-rehearsal"]:
        p.append("the environment isn't exactly dev-rehearsal, once")
    if not any(s == "runs-on: ubuntu-24.04" for _, s in c) or not any(s.startswith("timeout-minutes:") for _, s in c):
        p.append("not GitHub-hosted ubuntu-24.04 with a timeout")
    if any(s.startswith("uses:") or s.startswith("- uses:") for _, s in c):
        p.append("an action is used (uses:)")
    if text.count("secrets.") != 1 or [s for _, s in c if SECRET_REF in s] != [f"HARNESS_SECRET: {SECRET_REF}"]:
        p.append("the secret isn't referenced exactly once, as the step's HARNESS_SECRET env")
    if [s for _, s in c if "github.run_id" in s] != ["RUN_ID: ${{ github.run_id }}"]:
        p.append("the run id isn't github.run_id, through the step's env")
    body = run_block(text)
    if body is None:
        p.append("no run: | script")
        return p
    if "${{" in body:
        p.append("an expression inside the run: script")
    if re.search(r"\bset\s+-[a-z]*x", body) or "xtrace" in body:
        p.append("set -x in the script")
    curl = [l for l in body.splitlines() if "curl " in l]
    if len(curl) != 1:
        p.append("not exactly one curl")
    else:
        l = curl[0]
        if re.search(r"(^|\s)(-v|--verbose|-i|--include|--trace\S*)(\s|$)", l):
            p.append("curl is verbose or includes headers in its output")
        if "HARNESS_SECRET" in l.split("|", 1)[-1]:
            p.append("the secret is on curl's command line")
        for need in ("-H @-", "-o /dev/null", "-D /dev/null", "-w '%{http_code}'", "--proto =https", URL):
            if need not in l:
                p.append(f"curl lacks {need}")
        if not l.lstrip().startswith("status=$(printf 'authorization: Bearer %s\\n' \"$HARNESS_SECRET\" | curl "):
            p.append("the header isn't piped to curl's stdin by printf (a builtin: never in any argv)")
    if body.rstrip().splitlines()[-1].strip() != '[ "$status" = 200 ]':
        p.append("the script doesn't end by failing on anything but 200")
    return p


def run_step(body, secret, run_id, stub_status, stub_exit=0):
    """The script under bash -eo pipefail, with a stub curl that records its argv and stdin: (exit, stdout, argv, stdin)."""
    with tempfile.TemporaryDirectory() as d:
        stub = os.path.join(d, "curl")
        with open(stub, "w") as f:
            f.write("#!/bin/sh\n"
                    f"printf '%s\\n' \"$@\" > {d}/argv\n"
                    f"cat > {d}/stdin\n"
                    f"[ {stub_exit} = 0 ] || exit {stub_exit}\n"
                    f"printf '%s' {stub_status}\n")
        os.chmod(stub, stat.S_IRWXU)
        env = {"PATH": f"{d}:/usr/bin:/bin", "HARNESS_SECRET": secret, "RUN_ID": run_id}
        r = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", body], env=env,
                           capture_output=True, text=True, timeout=30)
        read = lambda n: open(os.path.join(d, n)).read() if os.path.exists(os.path.join(d, n)) else None  # noqa: E731
        return r.returncode, r.stdout, read("argv"), read("stdin")


text = open(WORKFLOW).read()
check("the workflow keeps every rule", problems(text) == [], problems(text))

body = run_block(text)
SECRET = "A" * 21 + "_-" + "b" * 20  # (43 base64url characters, the mint's shape; a test value)
rc, out, argv, stdin = run_step(body, SECRET, "47814604590", 200)
check("200: passes, prints the status line alone", rc == 0 and out == "rehearsal-signin: HTTP 200\n", f"{rc} {out!r}")
check("the secret reaches curl on stdin only, never in argv",
      argv is not None and SECRET not in argv and stdin == f"authorization: Bearer {SECRET}\n", f"{argv!r} {stdin!r}")
check("curl posts to the harness route with the run id",
      argv is not None and URL + "47814604590" in argv.splitlines() and "-H" in argv.splitlines(), argv)
rc, out, _, _ = run_step(body, SECRET, "47814604590", 403)
check("403 (a refused or mismatched secret): fails, status shown", rc != 0 and out == "rehearsal-signin: HTTP 403\n", f"{rc} {out!r}")
rc, out, _, _ = run_step(body, SECRET, "47814604590", 200, stub_exit=7)
check("a failed request: fails as 000", rc != 0 and out == "rehearsal-signin: HTTP 000\n", f"{rc} {out!r}")
rc, out, argv, _ = run_step(body, "", "47814604590", 200)
check("an empty secret: fails before any request", rc != 0 and argv is None, f"{rc} {argv!r}")
rc, out, argv, _ = run_step(body, SECRET, "47814604590;x", 200)
check("a malformed run id: fails before any request", rc != 0 and argv is None, f"{rc} {argv!r}")

# (each rule's mutant must be refused)
MUTANTS = [
    ("a pull_request trigger", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n")),
    ("pull_request_target", lambda t: t.replace("  workflow_dispatch:\n", "  pull_request_target:\n")),
    ("a schedule", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  schedule:\n    - cron: '0 * * * *'\n")),
    ("a dispatch input", lambda t: t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs:\n      who:\n        default: ''\n")),
    ("no main-only if", lambda t: t.replace("    if: github.ref == 'refs/heads/main'\n", "")),
    ("another environment", lambda t: t.replace("environment: dev-rehearsal", "environment: dev")),
    ("write permissions", lambda t: t.replace("permissions: {}", "permissions:\n  contents: write")),
    ("an action", lambda t: t.replace("    steps:\n", "    steps:\n      - uses: actions/checkout@v4\n")),
    ("the secret at job level", lambda t: t.replace("    environment: dev-rehearsal\n", "    environment: dev-rehearsal\n    env:\n      S: ${{ secrets.HARNESS_SECRET }}\n")),
    ("an expression in run:", lambda t: t.replace('"$RUN_ID" in', '"${{ github.run_id }}" in')),
    ("set -x", lambda t: t.replace("        run: |\n", "        run: |\n          set -x\n")),
    ("curl -v", lambda t: t.replace("curl -sS", "curl -v -sS")),
    ("the secret in curl's argv", lambda t: t.replace(
        "status=$(printf 'authorization: Bearer %s\\n' \"$HARNESS_SECRET\" | curl -sS --proto =https --max-time 30 --data '' -H @-",
        "status=$(curl -sS --proto =https --max-time 30 --data '' -H \"authorization: Bearer $HARNESS_SECRET\"")),
    ("the body printed", lambda t: t.replace(" -o /dev/null", "")),
    ("no fail on non-200", lambda t: t.replace('          [ "$status" = 200 ]\n', "")),
]
for name, m in MUTANTS:
    mt = m(text)
    check(f"mutant refused: {name}", mt != text and problems(mt) != [], "unchanged text" if mt == text else "accepted")

print(f"test-rehearsal-signin: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
