#!/usr/bin/env python3
"""The DEV deploy's own checks (run by scripts/check.sh, no network, no credentials):

1. .github/workflows/dev-deploy.yml, read line by line (the file keeps the plain shape these rules expect):
   - triggers: push to main and workflow_dispatch only; nothing for pull requests or other workflows;
   - the token secret appears once, in the Deploy step's env, and nowhere at job or workflow level;
   - no ${{ }} expression inside a run: script (inputs reach scripts through env only);
   - contents: read, environment dev, one concurrency group that never cancels, GitHub-hosted, checkout without
     persisted credentials, every action pinned to a full commit SHA, no continue-on-error, no set -x.
   Each rule's mutant (the secret at job level, a pull_request trigger, an input in a run: line, ...) is applied to
   the file's text here and must be refused.
2. scripts/dev-deploy.sh --dry-run rows: which token path is taken, that the saved token's value is never printed,
   and that a saved token (R2 Read only) gets the read-only R2 smoke (R2_SMOKE=read) while other tokens get the
   write round trip (#229).
"""
import os, re, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "dev-deploy.yml")
SECRET = "CLOUDFLARE_GPU_DEV_TOKEN"
SHA40 = re.compile(r"@[0-9a-f]{40}( #.*)?$")


def code_lines(text):
    """(index, indent, stripped) for each non-blank, non-comment line."""
    out = []
    for i, raw in enumerate(text.splitlines()):
        s = raw.strip()
        if s and not s.startswith("#"):
            out.append((i, len(raw) - len(raw.lstrip(" ")), s))
    return out


def block(lines, start):
    """The lines indented deeper than lines[start] that follow it."""
    ind = lines[start][1]
    out = []
    for ln in lines[start + 1:]:
        if ln[1] <= ind:
            break
        out.append(ln)
    return out


def problems(text):
    p = []
    lines = code_lines(text)
    body = "\n".join(s for _, _, s in lines)
    top = {s.split(":")[0]: k for k, (_, ind, s) in enumerate(lines) if ind == 0}
    # triggers
    for bad in ("pull_request", "pull_request_target", "workflow_run", "continue-on-error", "set -x", "secrets: inherit"):
        if bad in body:
            p.append(f"forbidden: {bad}")
    if "on" not in top:
        p.append("no on:")
    else:
        kids = [s for _, ind, s in block(lines, top["on"]) if ind == 2]
        if sorted(k.split(":")[0] for k in kids) != ["push", "workflow_dispatch"]:
            p.append(f"triggers must be push and workflow_dispatch only: {kids}")
        on = [s for _, _, s in block(lines, top["on"])]
        if "branches: [main]" not in on:
            p.append("push must be limited to main")
    # permissions, concurrency
    if "permissions" not in top or [s for _, _, s in block(lines, top["permissions"])] != ["contents: read"]:
        p.append("permissions must be contents: read only")
    if "concurrency" not in top or "cancel-in-progress: false" not in [s for _, _, s in block(lines, top["concurrency"])]:
        p.append("concurrency must never cancel")
    if "env" in top:
        p.append("no workflow-level env")
    for need in ("environment: dev", "runs-on: ubuntu-latest", "persist-credentials: false"):
        if need not in body.splitlines():
            p.append(f"missing: {need}")
    # actions pinned
    for _, _, s in lines:
        if s.startswith(("uses:", "- uses:")) and not SHA40.search(s):
            p.append(f"action not pinned to a commit: {s}")
    # job-level env (jobs.<id>.env, indent 4)
    for _, ind, s in lines:
        if ind == 4 and s.startswith("env:"):
            p.append("no job-level env")
    # the secret: once, in the Deploy step's env
    hits = [k for k, (_, _, s) in enumerate(lines) if "secrets." in s]
    if len(hits) != 1:
        p.append(f"secrets. must appear exactly once (found {len(hits)})")
    else:
        k = hits[0]
        _, ind, s = lines[k]
        if s != f"{SECRET}: ${{{{ secrets.{SECRET} }}}}":
            p.append(f"the secret line must be exactly {SECRET}: ${{{{ secrets.{SECRET} }}}}")
        # its parent is env:, and env's parent is the step named Deploy
        parents = [l for l in lines[:k] if l[1] < ind]
        env = parents[-1] if parents else None
        step = [l for l in lines[:k] if env and l[1] < env[1]]
        if not env or env[2] != "env:" or not step or step[-1][2] != "- name: Deploy":
            p.append("the secret must be in the Deploy step's env only")
    # no expressions inside run: scripts
    for k, (_, ind, s) in enumerate(lines):
        if s.startswith(("run:", "- run:")):
            script = [s.split("run:", 1)[1]] + [t for _, _, t in block(lines, k)]
            if any("${{" in t for t in script):
                p.append(f"an expression inside a run: script (line {lines[k][0] + 1})")
    return p


def mutants(text):
    """Each rule's counterexample: (name, mutated text). Every one must be refused."""
    m = []
    def sub(name, old, new):
        assert text.count(old) == 1, f"mutant anchor for {name!r} isn't unique"
        m.append((name, text.replace(old, new)))
    sub("the secret at job level", "    environment: dev\n", f"    environment: dev\n    env:\n      {SECRET}: ${{{{ secrets.{SECRET} }}}}\n")
    sub("the secret in the smoke step too", "          WORKOS_CLIENT_ID: client_", f"          {SECRET}: ${{{{ secrets.{SECRET} }}}}\n          WORKOS_CLIENT_ID: client_")
    sub("a pull_request trigger", "on:\n  push:\n", "on:\n  pull_request:\n  push:\n")
    sub("any branch on push", "    branches: [main]\n", "    branches: ['**']\n")
    sub("an input inside run:", 'bash scripts/dev-deploy.sh --ci --owner "$OWNER"', "bash scripts/dev-deploy.sh --ci --owner ${{ inputs.owner }}")
    sub("no environment gate", "    environment: dev\n", "")
    sub("an unpinned action", "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4", "actions/checkout@v4")
    sub("credentials persisted", "          persist-credentials: false\n", "")
    sub("cancel in progress", "cancel-in-progress: false", "cancel-in-progress: true")
    sub("write permissions", "  contents: read\n", "  contents: write\n")
    return m


def dry(args, env_extra, unset=()):
    env = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", SECRET, "DEV_WORKOS_CLIENT_ID", *unset)}
    env.update(env_extra)
    r = subprocess.run(["bash", os.path.join(ROOT, "scripts", "dev-deploy.sh"), "--dry-run", *args], cwd=ROOT, env=env,
                       capture_output=True, text=True, timeout=120)
    return r.returncode, r.stdout + r.stderr


def main():
    fails = []
    text = open(WORKFLOW).read()
    got = problems(text)
    if got:
        fails.append(f"workflow: {got}")
    for name, mutated in mutants(text):
        if not problems(mutated):
            fails.append(f"workflow mutant not refused: {name}")
    with tempfile.TemporaryDirectory() as t:
        fake = "fakeTOKENvalue_9f3c"
        secrets = os.path.join(t, "secrets"); os.mkdir(secrets)
        for f in ("workos", "runpod"):
            open(os.path.join(secrets, f), "w").write("unused\n")
        tokfile = os.path.join(t, "cf-token"); open(tokfile, "w").write(fake + "\n")
        none = os.path.join(t, "absent")
        ci = {SECRET: fake, "DEV_WORKOS_CLIENT_ID": "client_01ABC", "DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": none}
        rows = [
            ("--ci: the saved token from the env, read-only R2 smoke", ["--ci"], ci, 0, ["saved DEV deploy token from CLOUDFLARE_GPU_DEV_TOKEN", "R2_SMOKE=read", "--ci writes none"]),
            ("--ci with --owner", ["--ci", "--owner", "Ada@Example.com"], ci, 0, ["ada@example.com"]),
            ("--ci: no token", ["--ci"], {**ci, SECRET: ""}, 1, ["CLOUDFLARE_GPU_DEV_TOKEN is unset"]),
            ("--ci: an API token too", ["--ci"], {**ci, "CLOUDFLARE_API_TOKEN": "x"}, 1, ["CLOUDFLARE_API_TOKEN must be unset"]),
            ("--ci: a bad client id", ["--ci"], {**ci, "DEV_WORKOS_CLIENT_ID": "client_x;id"}, 1, ["isn't a WorkOS client id"]),
            ("--ci: a bad owner", ["--ci", "--owner", "x';--@a.b"], ci, 2, ["not an email address"]),
            ("host: the saved token file, read-only R2 smoke", [], {"DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, [f"from {tokfile}", "R2_SMOKE=read"]),
            ("host: an environment token, the write round trip", [], {"CLOUDFLARE_API_TOKEN": "x", "DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, ["CLOUDFLARE_API_TOKEN from the environment", "R2_SMOKE=write"]),
            ("host: no token, the cf sign-in path, the write round trip", [], {"DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": secrets}, 0, ["cf auth whoami", "R2_SMOKE=write"]),
        ]
        for name, args, env, want_rc, want in rows:
            rc, out = dry(args, env)
            if rc != want_rc:
                fails.append(f"dry run {name}: exit {rc}, wanted {want_rc}\n{out[-600:]}")
            for w in want:
                if w not in out:
                    fails.append(f"dry run {name}: missing {w!r}")
            if fake in out:
                fails.append(f"dry run {name}: the token's value was printed")
    src = open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read()
    # (the env token leaves the environment before any child runs: right after the arguments are read)
    if src.find(f"unset {SECRET}") < 0 or src.find(f"unset {SECRET}") > src.find("ROOT=$(git"):
        fails.append(f"dev-deploy.sh must unset {SECRET} before running anything")
    for f in fails:
        print("FAIL", f)
    print(f"test-dev-deploy: {'FAIL' if fails else 'ok'} ({len(mutants(text))} workflow mutants, 9 dry-run rows)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
